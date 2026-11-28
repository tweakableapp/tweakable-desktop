@@KIT_NAME@@  -  version @@VERSION@@
Tweakable Kit for Linux (@@KIT_SLUG@@, @@KIT_ARCH@@)
======================================================================

WHAT THIS IS
  A Tweakable "malleable app": a normal desktop app you reshape from the
  inside by talking to an AI, instead of hunting through settings. This
  download bundles two things that install into two places:

    - the Core : the shared runtime + AI assistant + safety sandbox. It is
                 installed ONCE per machine and reused by every Tweakable app.
    - the App  : the starter app itself - your movable, reshapeable copy.

HOW TO INSTALL  (per-user, no root / sudo needed - except on Ubuntu 23.10+)
  1. Unzip/extract this whole folder somewhere.
  2. Open a terminal in this folder and run:

         bash install.sh

     (Using "bash install.sh" rather than "./install.sh" so it works even if
     your extractor did not keep the script's executable bit - some graphical
     archive managers drop it.)

     On Ubuntu 23.10 or later (and distributions built on it), the installer
     asks your password once to add a small AppArmor profile: Ubuntu blocks
     the "user namespaces" the app's security sandbox is built on, unless a
     program has one. Without it the app cannot start, so declining stops the
     installation. The uninstaller removes the profile.

  3. Launch "@@KIT_NAME@@ v@@CORE_MAJOR@@" from your start menu (or the command
     the installer prints). The FIRST launch builds the app once - a short one-time wait -
     then it opens. Later launches are fast.

WHERE THINGS GO
    Core :  ~/.local/share/tweakable/@@KIT_SLUG@@/cores/@@CORE_MAJOR@@/
    App  :  ~/.local/share/tweakable/@@KIT_SLUG@@/apps/@@APP_SLUG@@/@@CORE_MAJOR@@/
  (or under $XDG_DATA_HOME/tweakable if you set that.) Your reshaped app and
  its data live in the App folder; re-installing never overwrites it.

UNINSTALL
    bash install.sh --uninstall        removes the Core + start-menu entry + icons
  Your reshaped App + data are always KEPT (a future reinstall picks them up);
  the uninstaller never deletes them. To remove an app, delete its folder
  yourself.

INTEGRITY
  This archive is signed by Tweakable (an Ed25519 signature over the whole
  file, published beside the download). You can check it before installing
  with the standard minisign tool - the "Verify a download" page of the
  Tweakable website explains how. There is no separate OS code-signing on
  Linux - trust rests on that signature plus HTTPS delivery.
