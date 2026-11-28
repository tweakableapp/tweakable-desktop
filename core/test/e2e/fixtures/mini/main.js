// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license

const { app, BrowserWindow } = require('electron');
app.whenReady().then(() => {
  // show:true so the window actually paints a frame under Xvfb - a hidden
  // window never composites, which makes page.screenshot() hang (esp. with
  // --disable-gpu).
  const win = new BrowserWindow({ width: 420, height: 320, show: true });
  win.loadURL('data:text/html,<title>Mini</title><h1 id="hi">hello</h1>');
  win.webContents.once('did-finish-load', () => console.log('[mini] window shown'));
});
