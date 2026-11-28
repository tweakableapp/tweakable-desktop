# Security policy

Please report a security problem in Tweakable Desktop privately, never in a public issue or discussion:

- on GitHub: the repository's **Security** tab, then **Report a vulnerability** (private to the
  maintainers), or
- by email: contact@tweakable.app

Say what you found, how to reproduce it, and which versions and OS you used. We answer as soon as we can
and keep you informed until it is fixed; you are credited in the fix's notes unless you prefer not to be.

This is about Tweakable Desktop as we ship it: the core, which no change to an app can modify, and the
starter app in its official version, before any change made with the Assistant. A weakness that exists
only in an app someone reshaped is part of that copy (its owner can undo the change from the app's
change history), unless the Assistant got there by escaping its sandbox: that is always in scope. Not
sure? Report it anyway, and say whether the app was changed.

What counts here: the core's sandbox around the Assistant (a way out of its cage), the signing and update checks, the license checks, and anything that exposes a user's data or keys.

Fixes go into the latest release only: please check that the problem is still there in it.
