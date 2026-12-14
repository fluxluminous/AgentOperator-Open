# App shell template: the pieces an app adds itself

The baseline for personal apps (thin native Swift shell, screens served live by the app's own
backend) is in `.agent/handoff/app-kit-spec-2026-12-13.md`. This folder holds the template
pieces that let an app add its own native parts **without editing any template file**. Nothing
in this folder names a person, a Mac or an app: an app's own things live in its own repo, next to
its `FleetApp.json`.

| Piece | Files | What the app writes |
|---|---|---|
| 1. Launch hook | `native/App/App/FleetAppHooks.swift`, `FleetAppHookList.swift` (written by the patcher), `AppDelegate.swift`, `FleetShellViewController.swift` | a type conforming to `FleetAppLaunchHook`, named in `native.launch_hooks` |
| 2. Patcher | `tools/fleetapp_patch.py` | `native.files`, `native.entitlements`, `native.info_plist` |
| 0. Base project and one step | `base/ios/` (stock Capacitor CocoaPods project, version in `base/BASE.json`), `tools/fleetapp_make.py` | nothing: it reads `FleetApp.json` |
| 3. Quick actions | `native/App/App/QuickActions.swift`, `QuickActionsPure.swift`, `SceneDelegate.swift`, `web/quickactions.js` | `native.quick_actions`, and one call in the page |

The example app in `example/` (`FleetApp.json` and `native/ExampleSync.swift`) is what the tests
patch in; copy its shape.

## 0. Make the app's iOS project in one step

```
python3 templates/app-shell/tools/fleetapp_make.py <app>/FleetApp.json [<app>/ios]
```

Copies the base project (the stock Capacitor CocoaPods project, shipped here, version in
`base/BASE.json`) to `<app>/ios` (keep that folder out of git: it is made again each run), points
its Podfile at a Capacitor iOS source already on this Mac, runs the patcher below, then
`pod install --no-repo-update` (path pods only, nothing fetched). The Capacitor source is
`--capacitor-ios <dir>`, or `"capacitor_ios"` in FleetApp.json, or `node_modules/@capacitor/ios`
next to or above FleetApp.json, or the voice app's own resolved copy in this repo. Its major
version must match the base's. The copy is built beside `<app>/ios` and swapped in only when the
patch succeeded; it replaces only a folder it made itself (exit 3 otherwise). `--no-pods` skips
pod install (exit 4 when CocoaPods is missing or fails; the project is written).

Then build with `xcodebuild -workspace <app>/ios/App/App.xcworkspace -scheme App
-disableAutomaticPackageResolution ...`. Change the app by changing `FleetApp.json` or its files and
running the step again, never by editing `<app>/ios` by hand.

## FleetApp.json

```json
{
  "slug": "example",
  "name": "Example",
  "bundle_id": "com.example.app",
  "team": "ABCDE12345",
  "ios_min": "17.0",
  "device_family": "iphone",
  "orientations": ["portrait"],
  "icon": "icon-1024.png",
  "capacitor": {"server": {"url": "https://example.invalid/app/", "errorPath": "offline.html"}},
  "native": {
    "files": ["native/ExampleSync.swift"],
    "resources": [{"from": "web/offline.html", "to": "public/offline.html"}, "native/example-defaults.json"],
    "launch_hooks": ["ExampleSync"],
    "entitlements": {"com.apple.developer.usernotifications.time-sensitive": true},
    "info_plist": {
      "UIBackgroundModes": ["fetch", "processing"],
      "BGTaskSchedulerPermittedIdentifiers": ["com.example.app.refresh"]
    },
    "quick_actions": [
      {"type": "new-photo", "title": "Take a photo", "icon": "camera", "route": "#/new?mode=camera"}
    ]
  }
}
```

Paths are relative to `FleetApp.json`. Each key is optional; a key left out keeps the template's
own value (and dropping one later puts the template's value back).

- `name`: the display name (Info.plist `CFBundleDisplayName`; also `appName`).
- `bundle_id`, `team` (10 character Apple team id), `device_family` (`iphone`, `ipad`,
  `universal`): the App target's build settings.
- `orientations`: the screen orientations (`portrait`, `portrait-upside-down`, `landscape-left`,
  `landscape-right`); replaces the stock lists for iPhone and iPad.
- `ios_min`: the iOS minimum for this app (the template's own is 15.0; HealthKit query
  descriptors, for example, need 17.0). Sets the App target's deployment target and the
  Podfile's platform.
- `icon`: a 1024x1024 PNG, or an `.appiconset` folder; becomes the `FleetAppIcon` set and the
  App target's icon.
- `capacitor`: written into `App/capacitor.config.json` with `appId` (from `bundle_id`), `appName`
  and `webDir: public`. `server.url` is where the page comes from; `errorPath` names the offline
  page in `public/`.
- `native.files`: Swift files only, added to the App target.
- `native.resources`: any other file the app bundles: `"path"` goes to the top of `App/` under
  its own name and joins the Resources phase; `{"from": ..., "to": "public/..."}` goes under a
  folder the project bundles (the stock `public`); a folder copies everything in it. Swift files
  and `capacitor.config.json` are refused here (use `native.files` and `capacitor`).

## 1. Launch hook: native work before any page loads

iOS may start the app in the background with no web view (a HealthKit background delivery, a
background task, a region crossing), so a plugin's `load()` may never run. Work that must answer
such a launch starts from `AppDelegate`, which calls every listed hook once, in list order:

```swift
enum ExampleSync: FleetAppLaunchHook {
    static func launch(_ options: [AnyHashable: Any]) {
        // start observers, register background tasks, resume the upload queue; return at once
    }
    static func plugins() -> [AnyObject] { [ExampleSyncPlugin()] } // optional: the page's face over it
}
```

Name the type in `native.launch_hooks`. `plugins()` (default: none) returns CAPPlugin objects the
shell registers when the page's bridge loads, so the app's plugins need no edit of the shell view
controller either. Keep state in a native singleton the hook starts; the plugin only reads it
(push with `notifyListeners` while the page is alive, and a `status()` method the page calls at
boot and on every return to front).

## 2. Patcher: one step, repeatable, loud on conflict

```
python3 templates/app-shell/tools/fleetapp_patch.py <copy>/ios/App <app>/FleetApp.json
```

`fleetapp_make.py` runs it; run it alone only on a copy you keep yourself. One run copies the
template's Swift files and the app's own files into the copy's `App/`, adds them to the App
target, writes `FleetAppHookList.swift` from `launch_hooks`, copies the resources, writes
`capacitor.config.json` (and `config.xml` and `public/index.html` when missing, as `cap sync`
would), sets the identity (name, bundle id, team, device family, iOS minimum, icon), merges
`entitlements` into `App/App.entitlements` (made and wired into the target when missing) and
merges `info_plist` keys and the quick actions into `App/Info.plist`. Lists (for example
`UIBackgroundModes`) gain the missing items. It also removes the stock Main storyboard keys
(`UIMainStoryboardFile`, the scene's `UISceneStoryboardFile`: the template's SceneDelegate makes
the window, so iOS must not build the storyboard's view controller too) and turns the stock
`armv7` device capability into `arm64`.

- Repeatable: the last run is recorded in `App/.fleetapp-patch.json` and undone before the next,
  so running it again gives the same project and a removed file, key or quick action leaves
  nothing behind.
- Loud on conflict (exit 3, nothing written): an app file or resource named like a template or
  project file, a resource under a folder the project does not bundle, a key the template already
  sets to another value, a patched file, key, build setting or Podfile platform changed by hand
  since the last run, an existing `capacitor.config.json` the patcher did not write when
  `capacitor` is given, a launch hook no app file declares. A bad `FleetApp.json` exits 2.

## 3. Quick actions: held on a cold launch until the page asks

List up to four in `native.quick_actions` (`type`, `title`, optional `subtitle`, `icon` as an SF
Symbol name, `route` as a page address, `userInfo`). The patcher writes them into Info.plist.
`SceneDelegate` hands a cold launch's item and a warm one to `QuickActionsLink`: with a page
listener it goes there at once; otherwise it is held (his last tap wins) until the page calls
`take()`, the same way PhoneAlerts holds a tapped notification. A held action older than 5 minutes
is dropped, so a much later reload never acts on an old tap.

In the page, once at boot after the router is ready:

```js
import { startQuickActions } from './quickactions.js';
startQuickActions((a) => { location.hash = a.route || '#/'; }); // a = {type, userInfo, route?}
```

It returns false on a shell without the plugin (a browser, an older build): no quick actions, no
error.

## Tests

`scripts/test_fleet.sh templates/app-shell/tests/test_fleetapp_patch.py`: the one step make
(offline, same bytes again, a failed run changes nothing), the patcher on the base project and on
a copy of a real multi-target project (adds, idempotence, config changes, conflicts, no Main
storyboard, resources and config files, identity set and taken back), the launch hooks and the quick action rules compiled alone for macOS (Foundation
only, no packages), the page helper under node, and a check that nothing personal is in this
folder.
