import type { PlatformKind } from "@mnevie/connector-kit/platform";
import type { MenuItemConstructorOptions } from "electron";

export function buildApplicationMenuTemplate(
  appName: string,
  platformKind: PlatformKind,
): MenuItemConstructorOptions[] {
  const editSubmenu: MenuItemConstructorOptions[] = [
    { role: "undo" },
    { role: "redo" },
    { type: "separator" },
    { role: "cut" },
    { role: "copy" },
    { role: "paste" },
    ...(platformKind === "macos"
      ? ([{ role: "pasteAndMatchStyle" }] satisfies MenuItemConstructorOptions[])
      : []),
    { role: "delete" },
    { role: "selectAll" },
  ];

  const viewSubmenu: MenuItemConstructorOptions[] = [
    { role: "reload" },
    { role: "forceReload" },
    { role: "toggleDevTools" },
    { type: "separator" },
    { role: "resetZoom" },
    { role: "zoomIn" },
    { role: "zoomOut" },
    { type: "separator" },
    { role: "togglefullscreen" },
  ];

  if (platformKind === "macos") {
    return [
      {
        label: appName,
        submenu: [
          { role: "about", label: `About ${appName}` },
          { type: "separator" },
          { role: "services" },
          { type: "separator" },
          { role: "hide", label: `Hide ${appName}` },
          { role: "hideOthers" },
          { role: "unhide" },
          { type: "separator" },
          { role: "quit", label: `Quit ${appName}` },
        ],
      },
      {
        label: "File",
        submenu: [{ role: "close" }],
      },
      {
        label: "Edit",
        submenu: editSubmenu,
      },
      {
        label: "View",
        submenu: viewSubmenu,
      },
      {
        label: "Window",
        submenu: [
          { role: "minimize" },
          { role: "zoom" },
          { type: "separator" },
          { role: "front" },
        ],
      },
    ];
  }

  return [
    {
      label: "File",
      submenu: [{ role: "quit", label: `Quit ${appName}` }],
    },
    {
      label: "Edit",
      submenu: editSubmenu,
    },
    {
      label: "View",
      submenu: viewSubmenu,
    },
    {
      label: "Window",
      submenu: [{ role: "minimize" }, { role: "close" }],
    },
  ];
}
