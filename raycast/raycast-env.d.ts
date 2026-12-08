/// <reference types="@raycast/api">

/* 🚧 🚧 🚧
 * This file is auto-generated from the extension's manifest.
 * Do not modify manually. Instead, update the `package.json` file.
 * 🚧 🚧 🚧 */

/* eslint-disable @typescript-eslint/ban-types */

type ExtensionPreferences = {
  /** MCP URL - The Streamable HTTP endpoint of your Shipshape MCP server. */
  "mcpUrl": string,
  /** Dashboard URL - The base URL of the Shipshape web interface, used for links to updates, services and activity. */
  "dashboardUrl": string,
  /** Authentication - OAuth signs in with the device authorization grant, discovered from the MCP URL. Bearer sends a static token. */
  "authMode": "oauth" | "bearer",
  /** Bearer Token - The listener's MCP_TOKEN. Used only when Authentication is Bearer token. */
  "token"?: string,
  /** OAuth Client ID - A public client registered with your authorization server that allows the device authorization grant. */
  "oauthClientId": string,
  /** OAuth Scope - Space-separated scopes requested at sign-in. */
  "oauthScope": string
}

/** Preferences accessible in all the extension's commands */
declare type Preferences = ExtensionPreferences

declare namespace Preferences {
  /** Preferences accessible in the `inbox` command */
  export type Inbox = ExtensionPreferences & {}
  /** Preferences accessible in the `updates` command */
  export type Updates = ExtensionPreferences & {}
  /** Preferences accessible in the `services` command */
  export type Services = ExtensionPreferences & {}
  /** Preferences accessible in the `activity` command */
  export type Activity = ExtensionPreferences & {}
  /** Preferences accessible in the `security` command */
  export type Security = ExtensionPreferences & {}
  /** Preferences accessible in the `menu-bar` command */
  export type MenuBar = ExtensionPreferences & {
  /** Menu Bar - Remove the icon from the menu bar while the inbox is empty. */
  "hideWhenEmpty": boolean
}
  /** Preferences accessible in the `sign-in` command */
  export type SignIn = ExtensionPreferences & {}
  /** Preferences accessible in the `sign-out` command */
  export type SignOut = ExtensionPreferences & {}
}

declare namespace Arguments {
  /** Arguments passed to the `inbox` command */
  export type Inbox = {}
  /** Arguments passed to the `updates` command */
  export type Updates = {}
  /** Arguments passed to the `services` command */
  export type Services = {}
  /** Arguments passed to the `activity` command */
  export type Activity = {}
  /** Arguments passed to the `security` command */
  export type Security = {}
  /** Arguments passed to the `menu-bar` command */
  export type MenuBar = {}
  /** Arguments passed to the `sign-in` command */
  export type SignIn = {}
  /** Arguments passed to the `sign-out` command */
  export type SignOut = {}
}

