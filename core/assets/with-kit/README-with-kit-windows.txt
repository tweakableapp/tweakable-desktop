@@APP_NAME@@  -  version @@APP_VERSION@@
together with @@KIT_NAME@@  -  version @@CORE_VERSION@@
For Windows (@@ARCH@@)
======================================================================

WHAT THIS IS
  "@@APP_NAME@@" is a desktop app made with @@KIT_NAME@@. Unlike an ordinary app, you can reshape it from the inside: you describe a change to its built-in AI assistant, review it, and keep or undo it.

  @@KIT_NAME@@ is the free program that runs such apps. This download carries BOTH, so that you need nothing else:

|    @@KIT_ARCHIVE@@
        The installer to run. It is @@KIT_NAME@@'s own installer, exactly as Tweakable publishes it (https://tweakable.app, under the name @@KIT_PUBLISHED_NAME@@): it installs @@KIT_NAME@@, then "@@APP_NAME@@".
|    data\@@APP_ARCHIVE@@
        "@@APP_NAME@@", as its maker exported it.

WHO MADE WHAT
  "@@APP_NAME@@" was made by the person who gave you this download, NOT by Tweakable, and Tweakable did not review it. Like any program, it can read and change the files of your account: install it only if you trust who gave it to you.

HOW TO INSTALL  (for your user only, no administrator needed)
  1. Extract this whole .zip somewhere (keep its structure). In Explorer: right-click the .zip, "Extract All...".

  2. In the extracted folder, double-click
|         @@KIT_ARCHIVE@@
     Windows may show a "Windows protected your PC" (SmartScreen) notice for a new publisher: choose "More info", then "Run anyway". The window that opens is @@KIT_NAME@@'s installer: it shows @@KIT_NAME@@'s license, then installs it.

  3. "@@APP_NAME@@" then asks you to confirm, installs and opens. If it does not start by itself, open the "data" folder and double-click
|         @@APP_ARCHIVE@@

  The FIRST launch builds the app once (a short wait, and it needs the network that one time). After that, open "@@APP_NAME@@" from the Start menu.

A NEWER VERSION OF THE APP LATER
  When the maker sends you a newer version, it is a single file (@@APP_EXTENSION@@). Double-click it: @@KIT_NAME@@ offers to update the app. Your data is kept, and it can keep the changes you made yourself.

WHERE THINGS GO
    @@KIT_NAME@@:
|        %LOCALAPPDATA%\Tweakable\@@KIT_SLUG@@\cores\@@CORE_MAJOR@@\
    Apps:
|        %LOCALAPPDATA%\Tweakable\@@KIT_SLUG@@\apps\
  Installing again never overwrites your own copy of an app nor its data.

UNINSTALL
    the app:
        in @@KIT_NAME@@'s assistant window, Settings > Global > Apps > Remove (your changes and data stay on this computer).
    @@KIT_NAME@@:
        Windows Settings > Apps > Installed apps > "@@KIT_NAME@@" > Uninstall (no app and no data is deleted; the apps stop running until it is installed again)

INTEGRITY
  This .zip itself is not signed. Inside it:
    - the installer is the exact file Tweakable published as @@KIT_PUBLISHED_NAME@@, with Tweakable's Windows signature. Its sha256 is:
|      @@KIT_SHA256@@
      You can compare it with the one shown on tweakable.app (the "How to verify" page explains how).
    - the app is not signed: it is as trustworthy as the person who gave it to you.
