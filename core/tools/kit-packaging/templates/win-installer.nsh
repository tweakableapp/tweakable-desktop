# SPDX-License-Identifier: LicenseRef-Tweakable
# Copyright (c) Tweakable - https://tweakable.app/license

# TEMPLATE for the Tweakable Windows installer's custom NSIS hooks.
# tools/kit-packaging/build-windows-kit.mjs fills the @@...@@ placeholders and writes the result
# to build/win-installer.generated.nsh, which electron-builder.win.yml pulls in via `nsis.include`.
# Do NOT edit the generated copy - edit THIS template.
#
# Six groups of custom hooks:
#
#  1. preInit - override electron-builder's default per-user install dir. By default the Core would
#     land flat at %LOCALAPPDATA%\Programs\tweakable (unscoped). We scope it by Kit SLUG + MAJOR,
#     under the ONE Tweakable data root, as a SIBLING of the apps tree:
#         Core:  %LOCALAPPDATA%\Tweakable\<kitSlug>\cores\<major>\
#         Apps:  %LOCALAPPDATA%\Tweakable\<kitSlug>\apps\<appSlug>\<major>\
#     (<kitSlug> = the Kit's marketplace slug from tweakable.json, substituted by build-windows-kit.mjs)
#     so majors/Kits never collide and a core uninstall (which wipes only $INSTDIR = the cores dir)
#     never touches the apps + data. electron-builder reads InstallLocation from ${INSTALL_REGISTRY_KEY}
#     in .onInit; preInit pre-seeds it. (See app-location.ts tweakableKitCoreDir / tweakableKitAppsRoot.)
#
#  2. customInstallMode - force a PER-USER install and HIDE the all-users/current-user chooser.
#     Per-user = no UAC, a user-owned (writable) install dir, and the AppContainer cage ACL
#     (the sandbox helper's --grant-install) self-heals at runtime.
#
#  3. customInstall - first STOP the install if the payload extraction left no Core exe (step 0). Then
#     place the STARTER APP into the shared Tweakable data root under the TEMPLATE + CLONE model so the
#     core discovers a clone and first launch builds + opens it (the two-layer install: core here, app in
#     the data root). Mirrors the Linux install.sh "template + initial clone" step: an immutable
#     template\ seed (OVERWRITTEN in place every install, so a version update refreshes it; never
#     launched or reshaped) plus the initial malleable CLONE at user-apps\<INITIAL_SLUG>\, materialized
#     ONCE and NEVER clobbered on a later update - so the user's reshaped copy + its data.db survive an
#     update. It also rewrites the Start-menu / desktop shortcuts to be IDENTITY-BOUND
#     (--app=<appSlug>), mirroring the Linux .desktop Exec, so the Core resolves the clone at launch.
#     Then it REGISTERS THE APP-FILE ASSOCIATION: a per-Kit ProgID + the .tweakable-<slug> extension, routing
#     to THIS Core's `tweakable.exe --install-app "%1"` receiver, so a downloaded App file of this Kit opens by
#     double-click / "Open with" / share. Written every install so the LAST-INSTALLED major owns it (as on
#     Linux, which re-points only on uninstall). No tweakable-<slug>:// URL scheme is registered (see step d).
#     Then it has the Core copy the SIGNED licensing marker out of this installer's own kit.json trailer into
#     the core-owned .tweakable\kit\<major>\kit.json (`tweakable.exe --extract-kit-json "$EXEPATH"`), place
#     the Kit license (`--place-kit-license`), and make every app of this major an "Open with" choice
#     (`--sync-open-with`).
#     Last (step g), it looks for an APP FILE BESIDE THIS INSTALLER: `data\*.@@APP_EXT@@` in the folder the
#     installer was run from - the layout of an app exported "with the Kit" (src/kit-bundle.ts: this
#     installer at the top of the .zip, the app in `data\`). Found = the finish page hands it to the Core
#     (group 5). Not in a silent install, not in an update.
#
#  4. customUnInit + customUnInstall - the uninstaller NEVER deletes any user app or copy. It removes ONLY
#     the Core ($INSTDIR = the cores tree, wiped by the stock uninstall) + the shortcuts + the STARTER app's
#     immutable template\ for THIS major (the template is Kit-provided content the installer laid down, not
#     user data - the agent can never edit it, it is useless without a Core, and a Kit reinstall recreates
#     it, so it belongs to the Core's lifecycle; as install.sh's `rm -rf "$template_dir"`) + (on a REAL
#     uninstall) re-points the App-file association at a surviving major of the same Kit, or removes it when
#     none is left (as install.sh --uninstall). Everything else under the sibling apps tree AND the
#     core-owned per-app store are OUTSIDE $INSTDIR / left untouched, so every user CLONE (user-apps\*), its
#     data.db + change history, the segment scaffold (never pruned) and any downloaded-app segment survive.
#     Removing the Core (and the regenerable template) is reversible (reinstalling the Kit makes the kept
#     apps runnable again); deleting a user's reshaped clone is not - so we never do it. Same rules as the
#     Linux install.sh uninstall path.
#       - customUnInit (un.onInit, before the wizard): WARN that removing the shared Core stops every
#         app built on this Kit + major until it is reinstalled. Enumerate apps\*\<major> and, when apps
#         BEYOND the starter exist (downloaded apps under their own marketplace-slug app slug), warn more
#         strongly + itemize them. Always state the apps are KEPT + give the path. OK continues; Cancel
#         cleanly Quits (nothing removed). Skipped when Silent (an in-place update runs the uninstaller
#         with /S and must neither block on a dialog nor be warned).
#       - customUnInstall (start of the uninstall section, before the Core files go): on a REAL uninstall
#         it first has the Core revoke the kept copies' shared-folder grants (`--revoke-cage-grants`) and
#         remove this major's "Open with" entries (`--unregister-open-with`), then
#         removes ONLY the starter's regenerable template\ for this major (never a user-apps\ clone, the
#         segment scaffold, or a downloaded-app segment) and re-points/removes the App-file association;
#         then it offers (interactive, non-update only) to open the kept-apps folder. The stock
#         deleteAppDataOnUninstall is disabled in electron-builder.win.yml (it targets the wrong
#         %APPDATA% names), and we clean NO user app data ourselves, so nothing here removes a user's clone
#         data. (A stale applied oid a reinstall might meet self-heals - see launch-baseline.ts - but the
#         kept history means that path is normally not exercised.)
#
#  5. customFinishPage - the stock finish page with its "Run" box, whose action is ours: when step g found
#     an app file beside the installer, the box starts the Core's receiver on it
#     (`tweakable.exe --install-app "<file>"`: the Core asks its own "not reviewed by Tweakable" question,
#     installs the app and opens it) INSTEAD of opening the starter app - the person who received an app
#     with the Kit gets the app they were given, not a starter nobody announced, and never two windows at
#     once. Otherwise it does what electron-builder's own does (assistedInstaller.nsh StartApp). So a person
#     who received `<app>-with-<kit>.zip` has ONE action: extract, run the installer. Run from INSIDE the
#     .zip (Explorer extracts the .exe alone to a temp folder), there is no `data\` beside it: the Kit
#     installs alone, and the bundle's README says to double-click the app file.
#
#  6. customInit - before the wizard: keep the Kit that is already installed when this installer has
#     nothing newer to bring. An installer that comes with an app may be older than the receiver's Kit,
#     and the stock installer installs over a newer version without a word. With an app file beside it and
#     the SAME or a NEWER Kit installed, the Kit is kept, the app file goes to the installed Core and the
#     installer ends; with no app file and a NEWER Kit installed, it asks first. Not when Silent, not in
#     an update.
#
#  Plus customHeader (installer + uninstaller): the messages about the RUNNING Kit ("... is running. Click
#  OK to close it.", "... cannot be closed", "Closing running ...") name it `<Kit name> v<major>`, not the
#  productName with the NEW full version - in an update the running Kit is the OLD one. Generated by
#  build-windows-kit.mjs (nsis-running-messages.mjs) for every installer language. With them, the
#  installer's own messages about an app beside it (groups 3 and 6), in English and French
#  (nsis-pickup-messages.mjs).

# Where this major's Core is installed (per user, scoped by Kit slug + major: group 1).
!define TWEAKABLE_CORE_DIR "$LOCALAPPDATA\Tweakable\@@KIT_SLUG@@\cores\@@CORE_MAJOR@@"

!macro customHeader
@@RUNNING_APP_MESSAGES@@
@@PICKUP_MESSAGES@@
!macroend

!macro preInit
  # Pre-seed the install dir so .onInit picks it up (electron-builder's documented override path).
  # Per-user install -> HKCU; write both registry views so WOW64 redirection can't miss it.
  SetRegView 64
  WriteRegExpandStr HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation "${TWEAKABLE_CORE_DIR}"
  SetRegView 32
  WriteRegExpandStr HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation "${TWEAKABLE_CORE_DIR}"
!macroend

!macro customInstallMode
  # Pin current-user; the install-mode page's PRE aborts (skips) when this is "1".
  # (node_modules/app-builder-lib/templates/nsis/multiUserUi.nsh)
  StrCpy $isForceCurrentInstall "1"
!macroend

# The app file beside this installer, into $tweakableAppFile ("" when there is none): the FIRST
# `data\*.@@APP_EXT@@` of the folder the installer was run from, and only a file. That is where an app
# exported "with the Kit" has it once its .zip is extracted (src/kit-bundle.ts). Run from inside the .zip
# there is no `data\` beside the installer: nothing found.
!macro tweakableFindAppFile
  StrCpy $tweakableAppFile ""
  Push $0
  Push $1
  ClearErrors
  FindFirst $0 $1 "$EXEDIR\data\*.@@APP_EXT@@"
  ${IfNot} ${Errors}
    ${If} $1 != ""
    ${AndIfNot} ${FileExists} "$EXEDIR\data\$1\*.*"
      StrCpy $tweakableAppFile "$EXEDIR\data\$1"
    ${EndIf}
    FindClose $0
  ${EndIf}
  ClearErrors
  Pop $1
  Pop $0
!macroend

!macro customInit
  # KEEP THE KIT THAT IS ALREADY THERE. An installer that comes with an app (an export "with the Kit") may be
  # OLDER than the Kit its receiver already has, and nothing in the stock installer stops it from installing
  # over a newer one. So, before the wizard, for THIS major (its Apps & Features entry carries the installed
  # version; the Core's program must still be there):
  #   - an app file beside this installer, and the installed Kit is the SAME version or NEWER: the Kit is
  #     kept as it is, the app file goes to the INSTALLED Core's receiver, and this installer ends. As the
  #     Linux bundle's install.sh does ("the same or a newer one is kept").
  #   - no app file, and the installed Kit is NEWER: ask. Yes (the default) keeps it and ends; No installs
  #     this older version over it - going back on purpose stays possible.
  # Anything else installs as before (an older Kit is updated, the same version is installed again).
  # Not when Silent (nobody to ask: a script decides, as before), not in an update the Core started.
  !include "WordFunc.nsh"
  ${IfNot} ${Silent}
  ${AndIfNot} ${isUpdated}
    Push $R0 # the installed Kit's version ("" = none)
    Push $R1 # the installed Core's program
    Push $R2 # the installed version against this installer's: 0 the same, 1 newer, 2 older
    Push $R3 # ExecShellAsUser's result
    ReadRegStr $R0 HKCU "${UNINSTALL_REGISTRY_KEY}" "DisplayVersion"
    StrCpy $R1 "${TWEAKABLE_CORE_DIR}\${APP_EXECUTABLE_FILENAME}"
    ${If} $R0 != ""
    ${AndIf} ${FileExists} "$R1"
      ${VersionCompare} "$R0" "${VERSION}" $R2
      ${If} $R2 != 2
        !insertmacro tweakableFindAppFile
        ${If} $tweakableAppFile != ""
          MessageBox MB_OK|MB_ICONINFORMATION "$(tweakableKitKept)" /SD IDOK
          ${StdUtils.ExecShellAsUser} $R3 "$R1" "open" '--install-app "$tweakableAppFile"'
          Quit
        ${EndIf}
        ${If} $R2 == 1
          # Yes keeps it (Quit); No (IDNO +2) skips the Quit and installs.
          MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON1 "$(tweakableKitNewer)" /SD IDYES IDNO +2
          Quit
        ${EndIf}
      ${EndIf}
    ${EndIf}
    Pop $R3
    Pop $R2
    Pop $R1
    Pop $R0
  ${EndIf}
!macroend

!macro customInstall
  # (0) PAYLOAD CHECK. The stock extraction (Nsis7z) SILENTLY skips any file stored with a 7z coder it
  #     cannot decode and the install still "succeeds": with 7za's ARM64 filter applied to the payload, no
  #     tweakable.exe and no .dll get installed, and the finish page's "run now" hits a dead shortcut.
  #     finalize-windows-kit.mjs rejects such a payload at build time (nsis-payload.mjs); this is the
  #     install-time backstop: no Core exe (or Electron's own ffmpeg.dll) after extraction = stop with a
  #     clear error instead of laying down a Core that cannot start.
  ${IfNot} ${FileExists} "$appExe"
  ${OrIfNot} ${FileExists} "$INSTDIR\ffmpeg.dll"
    MessageBox MB_OK|MB_ICONSTOP \
      "This installer could not unpack the program files (tweakable.exe is missing).$\r$\n$\r$\nThe installer file is broken - please download it again. If it keeps happening, report it to Tweakable." \
      /SD IDOK
    SetErrorLevel 2
    Abort "Installation failed: the program files could not be unpacked."
  ${EndIf}

  # The app-major ROOT: <dataRoot>/<kitSlug>/apps/<appSlug>/<major>; dataRoot on Windows =
  # %LOCALAPPDATA%\Tweakable (src/app-location.ts tweakableKitAppDir).
  # Slug-first, then the app's on-disk app slug, then MAJOR - a sibling of the cores tree, so nothing
  # collides and a core uninstall (which wipes only the cores dir) never touches the app + data.
  # Under the template + clone model this dir is NOT a work tree: it holds template\ + user-apps\.
  #   $0 = the app-major root.
  StrCpy $0 "$LOCALAPPDATA\Tweakable\@@KIT_SLUG@@\apps\@@APP_SLUG@@\@@CORE_MAJOR@@"
  CreateDirectory "$0"

  # (a) TEMPLATE - overwrite in place, atomic-ish (mirror install.sh: stage a sibling copy, then swap).
  #     NSIS has no atomic dir replace, so we RMDir /r the old template then Rename the staged one in -
  #     the small window Linux's stage+swap also accepts. ALWAYS overwrite (a version update must
  #     refresh the template). CopyFiles a dir (no wildcard) copies it INTO the destination parent, so
  #     "resources\@@APP_SLUG@@" (shipped inside the core as extraResources) lands at $0\@@APP_SLUG@@;
  #     rename that to the staging leaf template.new, drop the old template, then swap the staged one in.
  RMDir /r "$0\template.new"
  CopyFiles /SILENT "$INSTDIR\resources\@@APP_SLUG@@" "$0"
  Rename "$0\@@APP_SLUG@@" "$0\template.new"
  RMDir /r "$0\template"
  Rename "$0\template.new" "$0\template"

  # (b) INITIAL CLONE - materialize ONCE from the template; NEVER clobber an existing clone. The
  #     decisive guard is "does the initial clone already exist?" (NOT the template, which is always
  #     overwritten above): if user-apps\<INITIAL_SLUG>\tweakable.json is present the user has already
  #     been reshaping it - leave it + its data.db untouched. CopyFiles the template INTO user-apps,
  #     then rename the copied leaf to <INITIAL_SLUG> (mirror `cp -a template initial_clone`).
  ${IfNot} ${FileExists} "$0\user-apps\@@INITIAL_SLUG@@\tweakable.json"
    CreateDirectory "$0\user-apps"
    CopyFiles /SILENT "$0\template" "$0\user-apps"
    Rename "$0\user-apps\template" "$0\user-apps\@@INITIAL_SLUG@@"
  ${EndIf}

  # (c) IDENTITY-BOUND shortcuts (mirror the Linux .desktop `Exec=... --app=<appSlug>`). electron-builder
  #     just created the Start-menu + desktop shortcuts with NO arguments (installer.nsh addStartMenuLink /
  #     addDesktopLink, run before this hook). We re-create them to pass --app=@@APP_SLUG@@ so the Core
  #     resolves the app's one copy at launch (`main`; none -> re-create it from the template - the zero-copy
  #     self-heal). runAfterFinish launches $newStartMenuLink,
  #     so the finish-page "run now" inherits the arg too. Guarded on FileExists so a shortcut the user
  #     unchecked is not resurrected; Delete first so CreateShortCut writes a clean link. The exe's own
  #     embedded icon is used (no explicit icon slot needed), so the brand icon still shows.
  #
  #     The DESCRIPTION must stay under 260 characters. ${APP_DESCRIPTION} is the core's package.json
  #     description (well over that); Windows' own IShellLink loader - what Explorer, WScript AND Electron's
  #     shell.readShortcutLink all use - handles at most MAX_PATH for it and then MISALIGNS every later
  #     field, so the shortcut reads back with garbled args / working dir / icon (the file itself is
  #     well-formed: a raw StringData parse shows the right `--app=` argument). That breaks the identity-bound
  #     launch (the Core then only copes by discovering the single copy) and the Core's launcher sync /
  #     uninstall scans. So the shortcuts get the short Linux `.desktop` Comment instead. Garbled arguments
  #     seen through WScript or after WinShell::SetLnkAUMI most likely come from this same overflow, not
  #     from those tools - re-check before concluding otherwise.
  #
  #     We still do NOT re-apply the AppUserModelID electron-builder set (WinShell::SetLnkAUMI): the Core does
  #     not call app.setAppUserModelId at runtime, so there is no process AUMI for a shortcut AUMI to
  #     correlate with today; the identity-bound launch argument is what this step must deliver.
  #
  #     The Core's launcher sync may have RENAMED + re-iconed these shortcuts after the app (app-launchers.ts
  #     syncWindowsAppLauncher). It keeps the registry ShortcutName pointing at the renamed file, so the stock
  #     setLinkVars (run before this hook) found it and moved it to this version's name. Drop the Core's record of the OLD
  #     installed branding with it: these are freshly installed shortcuts, and at the next launch the Core
  #     records them as the new installed values, then re-applies the copy's name + icon on top.
  Delete "$0\launcher-original.json"
  ${If} ${FileExists} "$newStartMenuLink"
    Delete "$newStartMenuLink"
    CreateShortCut "$newStartMenuLink" "$appExe" "--app=@@APP_SLUG@@" "$appExe" 0 "" "" "Malleable applications development"
    ClearErrors
  ${EndIf}
  ${If} ${FileExists} "$newDesktopLink"
    Delete "$newDesktopLink"
    CreateShortCut "$newDesktopLink" "$appExe" "--app=@@APP_SLUG@@" "$appExe" 0 "" "" "Malleable applications development"
    ClearErrors
  ${EndIf}

  # (d) APP-FILE ASSOCIATION. Route a downloaded  *.@@APP_EXT@@  file to THIS Core's receiver
  #     `tweakable.exe --install-app "%1"`. The peer of the Linux install.sh MIME handler, and independent of
  #     the starter app (the Core is the receiver). Per-user (HKCU\Software\Classes, no UAC) and per-Kit
  #     (keyed by the marketplace SLUG, SHARED by every major of this Kit). Written on EVERY install so the
  #     LAST-INSTALLED major owns the association while it is installed (as on Linux, which re-points only
  #     on uninstall); customUnInstall re-points to a surviving major or removes the keys. Windows routes a
  #     double-click by EXTENSION, not by content sniffing, so no `application/gzip` sub-classing is needed
  #     as on Linux.
  #     NOTE: the  @@APP_EXT@@://  URL scheme is deliberately NOT registered: the file download, the in-app
  #     Import and the "With the Kit" bundle are the install paths, and the Core has no fetch-from-URL
  #     install.
  #       - ProgID  Tweakable.@@KIT_SLUG@@.app  carries the friendly type name, DefaultIcon (the exe's own
  #         embedded icon) and the open command.
  #       - the extension  .@@APP_EXT@@  (brand-prefixed Kit slug) points at that ProgID.
  #     HKCU\Software\Classes is per-user and NOT WOW64-redirected, so a single (default-view) write is read
  #     by the shell regardless of the installer stub's bitness (unlike preInit's InstallLocation, which
  #     electron-builder reads back and so is written in both views).
  WriteRegStr HKCU "Software\Classes\Tweakable.@@KIT_SLUG@@.app" "" "${PRODUCT_NAME} app"
  WriteRegStr HKCU "Software\Classes\Tweakable.@@KIT_SLUG@@.app\DefaultIcon" "" "$appExe,0"
  WriteRegStr HKCU "Software\Classes\Tweakable.@@KIT_SLUG@@.app\shell\open\command" "" '"$appExe" --install-app "%1"'
  WriteRegStr HKCU "Software\Classes\.@@APP_EXT@@" "" "Tweakable.@@KIT_SLUG@@.app"
  # Tell the shell an association changed (SHChangeNotify SHCNE_ASSOCCHANGED, SHCNF_IDLIST).
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)'

  # (e) LICENSING MARKER. finalize-windows-kit.mjs put a SIGNED `licensing:{paid,signature}` marker into the
  #     kit.json envelope trailer of THIS installer .exe ($EXEPATH) - signed with the production kit signing
  #     key for a release, the dev kit signing key for a local build. The Core copies it core-owned to
  #     <kitRoot>\.tweakable\kit\<major>\kit.json - the CORE resolves that path, so it always matches the
  #     gate's reader - and the gate verifies the marker at every launch. A packaged Windows core treats a
  #     MISSING or INVALID marker as paid, so a failure here can only put the Kit on TRIAL, never unlock it:
  #     log it and carry on (never fail the install). Runs on EVERY install, so a newer installer's marker
  #     (e.g. a changed paid flag) replaces the old one; the Core's output lands in the log.
  Push $1
  nsExec::ExecToLog '"$appExe" --extract-kit-json "$EXEPATH"'
  Pop $1
  ${If} $1 != 0
    DetailPrint "Tweakable: could not place the licensing marker (exit $1) - this Kit may run as a trial."
  ${EndIf}
  Pop $1

  # (e2) KIT LICENSE (license-acceptance.ts placeInstallerAcceptedLicense). This installer's license page IS the
  #     user's acceptance, but it places no <kitRoot>\.tweakable\LICENSE itself. Without this step the first
  #     App install would place ITS license there, and the starter would then ask again for the license the
  #     user had already accepted. The Core places the license set build-windows-kit.mjs shipped in resources\kit-license\ -
  #     the same state install.sh (Linux) and the macOS self-install reach - and records it accepted for the
  #     starter. Runs on EVERY install, so a new Kit version's license text replaces the old one. Never fails
  #     the install: without it the starter simply asks for the license at its next launch.
  Push $1
  nsExec::ExecToLog '"$appExe" --place-kit-license'
  Pop $1
  ${If} $1 != 0
    DetailPrint "Tweakable: could not place the Kit license (exit $1) - the app will ask for it at its next launch."
  ${EndIf}
  Pop $1

  # (f) "OPEN WITH". Every app installed on this major - the starter just
  #     placed, and any app installed before - becomes an "Open with" choice for any file: a per-app ProgID
  #     Tweakable.@@KIT_SLUG@@.@@CORE_MAJOR@@.<appSlug> under HKCU\Software\Classes, listed in *\OpenWithProgids,
  #     running the app's own copy of the core's open-with launcher (Windows merges entries that run the same
  #     exe). The Core writes them (src/open-with-win.ts) - the same code that keeps them in step at every
  #     launch - so this only has to ask, after the shortcuts above exist (an entry mirrors its app's
  #     shortcut). Never fails the install: the app's next launch registers it anyway.
  Push $1
  nsExec::ExecToLog '"$appExe" --sync-open-with'
  Pop $1
  ${If} $1 != 0
    DetailPrint "Tweakable: could not register the apps for Open with (exit $1) - each app registers at its next launch."
  ${EndIf}
  Pop $1
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)'

  # (g) THE APP BESIDE THIS INSTALLER. An app exported "with the Kit" (src/kit-bundle.ts) is a .zip holding
  #     this installer, byte for byte as published, and the app's file in `data\`. Extracted, the app file is
  #     at $EXEDIR\data\<name>.@@APP_EXT@@: remember it for the finish page (customFinishPage), which hands
  #     it to the Core instead of opening the starter (the search: tweakableFindAppFile).
  #     Nothing is run here: the Core's receiver asks the person a question (the app was not reviewed by
  #     Tweakable), which must not come up under a progress bar - and never without a person:
  #       - a SILENT install (/S) shows no finish page and answers no question: no pickup;
  #       - an UPDATE started by the Core (--updated) re-opens what was running: no pickup.
  #     Run from inside the .zip there is no `data\` beside the installer: nothing found, the Kit alone.
  ${IfNot} ${Silent}
  ${AndIfNot} ${isUpdated}
    !insertmacro tweakableFindAppFile
    ${If} $tweakableAppFile != ""
      DetailPrint "$(tweakableAppComing)"
    ${EndIf}
  ${EndIf}
!macroend

!macro customFinishPage
  # The app file found beside this installer (customInstall step g), "" when there is none. Declared here:
  # electron-builder inserts this macro at the top level of the INSTALLER's script, before its sections.
  Var tweakableAppFile

  # The finish page's "Run" box. With an app file: the Core's receiver on it, as a double-click of the file
  # would start it (the file association of customInstall step d) - as the USER, like the stock action.
  # Without: electron-builder's own StartApp (assistedInstaller.nsh), unchanged.
  Function tweakableStartApp
    ${If} $tweakableAppFile != ""
      ${StdUtils.ExecShellAsUser} $0 "$appExe" "open" '--install-app "$tweakableAppFile"'
    ${Else}
      ${If} ${isUpdated}
        StrCpy $1 "--updated"
      ${Else}
        StrCpy $1 ""
      ${EndIf}
      ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "$1"
    ${EndIf}
  FunctionEnd

  !define MUI_FINISHPAGE_RUN
  !define MUI_FINISHPAGE_RUN_FUNCTION "tweakableStartApp"
  !insertmacro MUI_PAGE_FINISH
!macroend

!macro customUnInit
  # Removing this Kit uninstalls its shared Core, so EVERY
  # app built on this Kit + major stops working until it is reinstalled. Warn before anything is removed
  # (this runs in un.onInit, before the wizard) and let the user back out; the apps + data are ALWAYS kept.
  # Skip when Silent - an in-place update runs the uninstaller with /S and must neither warn nor block.
  ${IfNot} ${Silent}
    Push $0 # count of installed apps BEYOND the starter (downloaded apps, own-slug app slugs)
    Push $1 # FindFirst handle
    Push $2 # current apps\<appSlug> dir name
    Push $3 # itemized list of those app slug names
    Push $4 # the apps root path

    StrCpy $4 "$LOCALAPPDATA\Tweakable\@@KIT_SLUG@@\apps"
    StrCpy $0 0
    StrCpy $3 ""
    # Enumerate apps\* and count the ones (other than the reserved starter app slug) that have a dir for
    # THIS major - i.e. the extra apps that also depend on the Core we are about to remove. (The starter's
    # own copy lives under its app slug's user-apps\ and is not a separate app slug, so - as on Linux - it
    # is not itemized here; the warning covers it via "including the initial app".)
    FindFirst $1 $2 "$4\*.*"
    tweakableCountLoop:
      StrCmp $2 "" tweakableCountDone
      StrCmp $2 "." tweakableCountNext
      StrCmp $2 ".." tweakableCountNext
      StrCmp $2 "@@APP_SLUG@@" tweakableCountNext
      IfFileExists "$4\$2\@@CORE_MAJOR@@\*.*" 0 tweakableCountNext
        IntOp $0 $0 + 1
        StrCpy $3 "$3$\r$\n    - $2"
      tweakableCountNext:
      FindNext $1 $2
      Goto tweakableCountLoop
    tweakableCountDone:
    FindClose $1

    ${If} $0 > 0
      # Louder + itemized: apps beyond the starter also lose their Core.
      MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION|MB_DEFBUTTON1 \
        "Removing this Kit uninstalls its shared Core.$\r$\n$\r$\nThe apps you built with this Kit will STOP WORKING until you reinstall it - including the initial app and the $0 app(s) you added onto this Kit:$3$\r$\n$\r$\nYour apps and all their data are KEPT - this uninstaller never deletes them. They stay here:$\r$\n    $4$\r$\n$\r$\nContinue with the uninstall?" \
        /SD IDOK IDOK +2
      Quit
    ${Else}
      MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION|MB_DEFBUTTON1 \
        "Removing this Kit uninstalls its shared Core.$\r$\n$\r$\nThe apps you built with this Kit will STOP WORKING until you reinstall it - including the initial app and any app you made from it.$\r$\n$\r$\nYour apps and all their data are KEPT - this uninstaller never deletes them. They stay here:$\r$\n    $4$\r$\n$\r$\nContinue with the uninstall?" \
        /SD IDOK IDOK +2
      Quit
    ${EndIf}

    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Pop $0
  ${EndIf}
!macroend

!macro customUnInstall
  # NO user app/copy deletes here, ever (a user's reshaped app is not the uninstaller's to judge
  # disposable). The stock uninstall (this section, after this hook) wipes $INSTDIR = the Core's cores dir
  # + the shortcuts; the sibling apps tree (%LOCALAPPDATA%\Tweakable\<slug>\apps) and the core-owned
  # per-app store (%APPDATA%\<slug>-<major>\apps) are OUTSIDE $INSTDIR, so simply not touching them keeps
  # every user CLONE + data.db + change history. The pre-uninstall warning + dependent-app itemization are
  # in customUnInit. Here we (0) have the Core revoke the kept copies' shared-folder grants and (0b) remove
  # this major's "Open with" entries, (1) re-point or remove the App-file association, (2) remove the
  # STARTER app's regenerable template\ for this major (as install.sh does) and (2b) this major's licensing
  # marker - all on a real uninstall only - and (3) OFFER to open the kept-apps folder (interactive,
  # non-update runs).

  # (0) SHARED-FOLDER GRANTS. A copy whose assistant was given read-only shared folders left an ACE for its
  #     cage on each of them, recorded in this major's core.db; that copy's next launch would revoke or renew it, but the
  #     copies we keep may never launch again. So the Core revokes every recorded grant of this major FIRST,
  #     while its exe + sandbox helper are still in $INSTDIR (a copy still running is skipped; a failed revoke
  #     stays recorded for that copy's next launch). Nothing is lost: a kept copy launched after a reinstall
  #     grants its shared folders again. Real uninstall only (an in-place UPDATE keeps the Core and the
  #     grants); runs even when Silent. Never fails the uninstall.
  ${IfNot} ${isUpdated}
    Push $0
    nsExec::ExecToLog '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --revoke-cage-grants'
    Pop $0
    ${If} $0 != 0
      DetailPrint "Tweakable: could not revoke the shared-folder grants (exit $0) - kept copies revoke them at their next launch."
    ${EndIf}
    Pop $0
  ${EndIf}

  # (0b) "OPEN WITH" entries (customInstall step f). Every app of THIS major
  #      stops being an "Open with" choice: the Core removes their ProgIDs + catch-all values and their
  #      launcher copies (core-made files beside each template, not user data). Run by the Core while its exe
  #      is still in $INSTDIR; real uninstall only (an in-place UPDATE keeps them - the new install re-syncs);
  #      runs even when Silent. Another major's entries are its own. Never fails the uninstall.
  ${IfNot} ${isUpdated}
    Push $0
    nsExec::ExecToLog '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --unregister-open-with'
    Pop $0
    ${If} $0 != 0
      DetailPrint "Tweakable: could not remove the apps' Open with entries (exit $0)."
    ${EndIf}
    Pop $0
    System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)'
  ${EndIf}

  # (1) APP-FILE ASSOCIATION - re-point to a surviving major of THIS Kit, else remove it (as
  #     install.sh --uninstall does). Runs on a REAL uninstall only: skip during an in-place UPDATE (the same
  #     major is being replaced and customInstall rewrites the keys), but run even when Silent - a silent
  #     uninstall is still a genuine removal. DIVERGENCE from Linux: the stock uninstall wipes $INSTDIR (this
  #     major's cores dir) only AFTER this hook, so the current core still exists on disk here - we must
  #     EXCLUDE @@CORE_MAJOR@@ while scanning for a survivor (Linux removes the current core FIRST, then
  #     scans). Pick the FIRST surviving major found (matches install.sh's `break`).
  ${IfNot} ${isUpdated}
    Push $0 # FindFirst handle
    Push $1 # current cores\<major> dir name
    Push $2 # surviving other-major core exe path (empty = none left)
    Push $3 # cores root

    StrCpy $3 "$LOCALAPPDATA\Tweakable\@@KIT_SLUG@@\cores"
    StrCpy $2 ""
    FindFirst $0 $1 "$3\*.*"
    tweakableSurvivorLoop:
      StrCmp $1 "" tweakableSurvivorDone
      StrCmp $1 "." tweakableSurvivorNext
      StrCmp $1 ".." tweakableSurvivorNext
      StrCmp $1 "@@CORE_MAJOR@@" tweakableSurvivorNext
      IfFileExists "$3\$1\tweakable.exe" 0 tweakableSurvivorNext
        StrCpy $2 "$3\$1\tweakable.exe"
        Goto tweakableSurvivorDone
      tweakableSurvivorNext:
      FindNext $0 $1
      Goto tweakableSurvivorLoop
    tweakableSurvivorDone:
    FindClose $0

    ${If} $2 != ""
      # A sibling major survives: re-point the receiver at it (keep the ProgID / extension keys).
      WriteRegStr HKCU "Software\Classes\Tweakable.@@KIT_SLUG@@.app\DefaultIcon" "" "$2,0"
      WriteRegStr HKCU "Software\Classes\Tweakable.@@KIT_SLUG@@.app\shell\open\command" "" '"$2" --install-app "%1"'
    ${Else}
      # No major left: remove the association entirely.
      DeleteRegKey HKCU "Software\Classes\Tweakable.@@KIT_SLUG@@.app"
      DeleteRegKey HKCU "Software\Classes\.@@APP_EXT@@"
    ${EndIf}
    System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)'

    Pop $3
    Pop $2
    Pop $1
    Pop $0
  ${EndIf}

  # (2) STARTER TEMPLATE removal (as install.sh's `rm -rf "$template_dir"`). The starter app's immutable template\ is
  #     Kit-provided content the installer laid down (customInstall step a), NOT user data: the agent can never
  #     edit it, it is useless without a Core, and a Kit reinstall recreates it - so it belongs to the Core's
  #     lifecycle and is removed here alongside the Core. Scope is DELIBERATELY narrow: ONLY
  #     apps\@@APP_SLUG@@\@@CORE_MAJOR@@\template for the major being uninstalled. We NEVER touch a user-apps\
  #     clone (a detached copy that runs even with the template gone), NEVER prune the app segment/scaffold
  #     (leave apps\@@APP_SLUG@@\@@CORE_MAJOR@@ + its user-apps\ even if the template was its only other child),
  #     and NEVER touch a downloaded app's own segment (separately acquired, not regenerated by a Kit reinstall).
  #     Runs on a REAL uninstall only (skip an in-place UPDATE, which re-lays the template via customInstall);
  #     runs even when Silent - a silent uninstall is a genuine removal (mirror of block (1)).
  #     Same lifecycle: the Core's launcher-sync files for the starter's (now removed) shortcuts - the record of
  #     their installed branding + the customized .ico files built for them (app-launchers.ts
  #     syncWindowsAppLauncher). They describe the removed shortcuts; a reinstall re-creates both from the
  #     kept copies.
  ${IfNot} ${isUpdated}
    RMDir /r "$LOCALAPPDATA\Tweakable\@@KIT_SLUG@@\apps\@@APP_SLUG@@\@@CORE_MAJOR@@\template"
    Delete "$LOCALAPPDATA\Tweakable\@@KIT_SLUG@@\apps\@@APP_SLUG@@\@@CORE_MAJOR@@\launcher-original.json"
    Delete "$LOCALAPPDATA\Tweakable\@@KIT_SLUG@@\apps\@@APP_SLUG@@\@@CORE_MAJOR@@\tweakable-custom-@@APP_SLUG@@-*.ico"
  ${EndIf}

  # (2b) LICENSING MARKER removal (as install.sh --uninstall does). THIS major's
  #      kit.json marker (customInstall step e) is tied to the Core being removed. Real uninstall only (an
  #      in-place UPDATE re-places it). Only the per-major file + its now-empty dirs: .tweakable\ itself holds
  #      the LICENSE, the acceptance record and the licenses.json trial store, shared by every major - kept.
  ${IfNot} ${isUpdated}
    Delete "$LOCALAPPDATA\Tweakable\@@KIT_SLUG@@\.tweakable\kit\@@CORE_MAJOR@@\kit.json"
    RMDir "$LOCALAPPDATA\Tweakable\@@KIT_SLUG@@\.tweakable\kit\@@CORE_MAJOR@@"
    RMDir "$LOCALAPPDATA\Tweakable\@@KIT_SLUG@@\.tweakable\kit"
  ${EndIf}

  # (3) Offer to open the kept-apps folder (interactive, non-update runs only).
  ${IfNot} ${isUpdated}
  ${AndIfNot} ${Silent}
    Push $0
    StrCpy $0 "$LOCALAPPDATA\Tweakable\@@KIT_SLUG@@\apps"
    ${If} ${FileExists} "$0\*.*"
      # Neutral wording: this hook runs just BEFORE the Core files are removed, so it does not claim the
      # uninstall is finished. MB_DEFBUTTON2 keeps "No" (do not open) the default; /SD IDNO for silent.
      MessageBox MB_YESNO|MB_ICONINFORMATION|MB_DEFBUTTON2 \
        "Your Tweakable apps and all their data are KEPT here:$\r$\n$\r$\n    $0$\r$\n$\r$\nReinstall this Kit to use them again; to remove an app, delete its folder here manually.$\r$\n$\r$\nOpen this folder now?" \
        /SD IDNO IDNO +2
      ExecShell "open" "$0"
    ${EndIf}
    Pop $0
  ${EndIf}
!macroend
