// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Entry for the assistant panel bundle. Mounts the Svelte app into the window
// served over shell://ui/assistant.html.
//==============================================================================

import { mount } from 'svelte';
import './shared.css';
import App from './App.svelte';

const target = document.getElementById('assistant');
if (target) mount(App, { target });
