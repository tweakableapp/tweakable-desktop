@@APP_NAME@@  -  version @@APP_VERSION@@
together with @@KIT_NAME@@  -  version @@CORE_VERSION@@
For macOS
======================================================================

WHAT THIS IS
  "@@APP_NAME@@" is a desktop app made with @@KIT_NAME@@. Unlike an ordinary app, you can reshape it from the inside: you describe a change to its built-in AI assistant, review it, and keep or undo it.

  @@KIT_NAME@@ is the free program that runs such apps. This download carries BOTH, so that you need nothing else:

|    @@KIT_ARCHIVE@@
        The disk image to open. It is @@KIT_NAME@@'s own disk image, exactly as Tweakable publishes it (https://tweakable.app, under the name @@KIT_PUBLISHED_NAME@@).
|    data/@@APP_ARCHIVE@@
        "@@APP_NAME@@", as its maker exported it.

WHO MADE WHAT
  "@@APP_NAME@@" was made by the person who gave you this download, NOT by Tweakable, and Tweakable did not review it. Like any program, it can read and change the files of your account: install it only if you trust who gave it to you.

HOW TO INSTALL
  1. Extract this whole .zip (in Finder, a double-click does it).

  2. In the extracted folder, open
|         @@KIT_ARCHIVE@@
     A window opens: drag "@@KIT_NAME@@ v@@CORE_MAJOR@@" onto the Applications folder shown there. Then open it from Applications (leave the disk image open until the app is installed). macOS asks whether to open an app downloaded from the Internet, noting that Apple checked it for malicious software: click "Open". It shows @@KIT_NAME@@'s license. If @@KIT_NAME@@ is already installed on this Mac, skip the drag (a newer version you may have stays as it is): with the disk image still open, just open it from Applications.

  3. macOS may ask whether @@KIT_NAME@@ can access files in the folder you extracted this download into (your Downloads folder, for instance): click "Allow", it is how it finds the app beside the disk image. "@@APP_NAME@@" then asks you to confirm, installs and opens. If it does not start by itself, go back to the extracted folder, open the "data" folder and double-click
|         @@APP_ARCHIVE@@

  The FIRST launch builds the app once (a short wait, and it needs the network that one time). After that, open "@@APP_NAME@@" from Launchpad or Spotlight.

A NEWER VERSION OF THE APP LATER
  When the maker sends you a newer version, it is a single file (@@APP_EXTENSION@@). Double-click it: @@KIT_NAME@@ offers to update the app. Your data is kept, and it can keep the changes you made yourself.

WHERE THINGS GO
    @@KIT_NAME@@:
|        /Applications/@@KIT_NAME@@ v@@CORE_MAJOR@@.app
    Apps:
|        ~/Library/Application Support/Tweakable/@@KIT_SLUG@@/apps/
  Installing again never overwrites your own copy of an app nor its data.

UNINSTALL
    the app:
        in @@KIT_NAME@@'s assistant window, Settings > Global > Apps > Remove (your changes and data stay on this computer).
    @@KIT_NAME@@:
        drag "@@KIT_NAME@@ v@@CORE_MAJOR@@" from Applications to the Trash (no app and no data is deleted; the apps stop running until it is installed again)

INTEGRITY
  This .zip itself is not signed. Inside it:
    - the disk image is the exact file Tweakable published as @@KIT_PUBLISHED_NAME@@, signed with Tweakable's Apple Developer ID and notarized by Apple. Its sha256 is:
|      @@KIT_SHA256@@
      You can compare it with the one shown on tweakable.app (the "How to verify" page explains how).
    - the app is not signed: it is as trustworthy as the person who gave it to you.
