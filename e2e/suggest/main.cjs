// The app as it is, plus a note of which view is on top of the window: the list under the address
// bar must be drawn over the page, which the DevTools protocol cannot tell.
"use strict";

const { writeFileSync } = require("node:fs");
const { BaseWindow } = require("electron");
require("../../dist/main/main.js");

setInterval(() => {
  const top = BaseWindow.getAllWindows()[0]?.contentView.children.at(-1);
  if (top !== undefined) {
    writeFileSync(process.env.CHIPPER_SUGGEST_STATE, JSON.stringify({ url: top.webContents.getURL(), visible: top.getVisible(), bounds: top.getBounds() }));
  }
}, 50);
