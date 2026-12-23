# FileDeck iOS app

Bundle identifier: `solutions.dynacom.filedeck` (same as macOS and Android). Apple team: `3HAUJ9AR87`.

## How it works

- Rune has no windowing backend on iOS. UIKit owns the window and the frame loop.
- `desktop/crates/fd-ios` builds a static library with a small C ABI (`fd_ios_create`, `fd_ios_frame`, `fd_ios_resize`, `fd_ios_touch`, `fd_ios_wants_keyboard`, `fd_ios_has_secure_focus`, `fd_ios_insert_text`, `fd_ios_key`, `fd_ios_paste`, `fd_ios_keyboard_inset`, `fd_ios_destroy`). It draws the shared `fd-app` view through `rune::embed::LayerHost`.
- `desktop/ios` holds the Swift host: a `CAMetalLayer` view conforming to `UIKeyInput`, a `CADisplayLink`, touch forwarding, and software/hardware keyboard integration. XcodeGen builds the Xcode project from `desktop/ios/project.yml`.
- `desktop/scripts/build-ios.sh` builds the library, generates the project and runs `xcodebuild`.

## CI (`.github/workflows/ios-app.yml`)

The repository is public, so the workflow uses the GitHub-hosted `macos-latest` runner only.

| Event | Result |
| --- | --- |
| Pull request, push to `main` | Unsigned `iphoneos` build. It proves that the app compiles and links. |
| `workflow_dispatch` | Signed build. `filedeck-<version>-ios.ipa` and `.sha256` are workflow artefacts. With `publish=true` the IPA also goes to TestFlight. |
| Tag `desktop-v*` | Signed build, TestFlight upload, and the IPA plus checksum attach to the GitHub Release. |

Signing is automatic. `xcodebuild -allowProvisioningUpdates` uses the App Store Connect API key from the repository secrets `DYNACOM_APPLE_ASC_KEY_ID`, `DYNACOM_APPLE_ASC_ISSUER_ID` and `DYNACOM_APPLE_ASC_KEY_P8_BASE64`. The build number (`CFBundleVersion`) is the workflow run number, so each upload is unique.

## Before the first TestFlight upload

Create the app record once in App Store Connect (My Apps, New App) with bundle ID `solutions.dynacom.filedeck`. The API cannot create app records, and the upload fails without one. Xcode registers the App ID itself when the API key has the Admin or App Manager role.

## Known limits

- Rune draws on every display link tick. A later change can pause the link while the UI is idle.
