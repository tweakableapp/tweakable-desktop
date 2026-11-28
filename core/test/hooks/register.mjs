// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Registers the unit tests' module-resolution hooks (loader.mjs). Wired into
// `npm test` via `node --import ./test/hooks/register.mjs`. Test-only; see
// loader.mjs for what and why.
//==============================================================================

import { register } from 'node:module';

register('./loader.mjs', import.meta.url);
