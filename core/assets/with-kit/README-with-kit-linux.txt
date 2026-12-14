@@APP_NAME@@  -  version @@APP_VERSION@@
together with @@KIT_NAME@@  -  version @@CORE_VERSION@@
For Linux (@@ARCH@@)
======================================================================

WHAT THIS IS
  "@@APP_NAME@@" is a desktop app made with @@KIT_NAME@@. Unlike an ordinary app, you can reshape it from the inside: you describe a change to its built-in AI assistant, review it, and keep or undo it.

  @@KIT_NAME@@ is the free program that runs such apps. This download carries BOTH, so that one install gives you a working app:

|    kit/@@KIT_ARCHIVE@@
        @@KIT_NAME@@'s installer, exactly as Tweakable publishes it (https://tweakable.app), with its signature record beside it.
|    app/@@APP_ARCHIVE@@
        "@@APP_NAME@@", as its maker exported it.

WHO MADE WHAT
  "@@APP_NAME@@" was made by the person who gave you this download, NOT by Tweakable, and Tweakable did not review it. Like any program, it can read and change the files of your account: install it only if you trust who gave it to you.

HOW TO INSTALL  (for your user only)
  1. Extract this whole folder somewhere (keep its structure).
  2. Open a terminal in this folder and run:

|         bash install.sh

     It asks you to confirm, installs @@KIT_NAME@@ when you do not have it yet (a newer one already installed is kept as it is), then installs "@@APP_NAME@@" and offers to open it. On Ubuntu 23.10 or later it also asks for your password, once: @@KIT_NAME@@ needs a security permission there (an AppArmor profile). What each step printed is kept in install.log, in this folder.

  3. The FIRST launch builds the app once (a short wait, and it needs the network that one time). After that, open "@@APP_NAME@@" from your start menu.

  Options: --yes (do not ask), --no-launch (do not offer to open the app at the end), --no-starter-app (skip @@KIT_NAME@@'s own sample app), --force (install @@KIT_NAME@@ even if its checks find a problem).

A NEWER VERSION OF THE APP LATER
  When the maker sends you a newer version, it is a single file (@@APP_EXTENSION@@). Open it: @@KIT_NAME@@ offers to update the app. Your data is kept, and it can keep the changes you made yourself.

WHERE THINGS GO
    @@KIT_NAME@@:
|        ~/.local/share/tweakable/@@KIT_SLUG@@/cores/@@CORE_MAJOR@@/
    Apps:
|        ~/.local/share/tweakable/@@KIT_SLUG@@/apps/
  (or under $XDG_DATA_HOME/tweakable if you set that.) Installing again never overwrites your own copy of an app nor its data.

UNINSTALL
    the app:
        in @@KIT_NAME@@'s assistant window, Settings > Global > Apps > Remove (your changes and data stay on this computer).
    @@KIT_NAME@@:
|        bash ~/.local/share/tweakable/@@KIT_SLUG@@/uninstall.sh
        (no app and no data is deleted; the apps stop running until it is installed again)

INTEGRITY
  This archive itself is not signed. Inside it:
    - @@KIT_NAME@@'s installer is the exact file Tweakable published. Its sha256 is:
|      @@KIT_SHA256@@
      You can compare it with the one shown on tweakable.app (the "How to verify" page explains how).
    - the app is not signed: it is as trustworthy as the person who gave it to you.
